import { describe, expect, it, vi } from 'vitest';
import { ConfirmBroker } from '../src/exec/confirm.js';
import { describeConfirm, type ConfirmSubject } from '../src/exec/confirm-summary.js';
import { z } from 'zod';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import type { ToolDefinition } from '../src/tools/types.js';

/**
 * The words a human authorises from (§7.3, §11.3, App. D.3).
 *
 * The thing being guarded is not prettiness. It is that this text is written
 * by the server — from the catalog and the schema — rather than by the party
 * asking to act, and that a `${secret:}` reference cannot ride an argument
 * onto somebody's screen (§27).
 */
const ctx = { actor: 'Sleeper Service', dataDir: '/home/ada/.turminder' };

function subject(over: Partial<ConfirmSubject> = {}): ConfirmSubject {
  return {
    name: 'files.delete',
    description: 'Delete a file from the shared workspace. Git makes it recoverable.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, message: { type: 'string' } },
    },
    ...over,
  };
}

/** Every detail line as `label: value`, which is also what `text` carries. */
async function lines(handle: ConfirmSubject, args: unknown): Promise<string[]> {
  return (await describeConfirm(handle, args, ctx)).details.map(
    (d) => `${d.label}: ${d.value}`,
  );
}

describe('the title is a sentence the server wrote (§14.2)', () => {
  it('names the instance and the action, from the catalog description', async () => {
    const d = await describeConfirm(subject(), { path: 'a.md' }, ctx);
    expect(d.title).toBe('Sleeper Service wants to delete a file from the shared workspace');
    // The dot in the tool name never reaches a reader.
    expect(d.title).not.toContain('files.delete');
  });

  it('names the handler when a handler is the one asking', async () => {
    const d = await describeConfirm(
      subject(),
      { path: 'a.md' },
      { ...ctx, actor: 'Handler inbox-triage' },
    );
    expect(d.title.startsWith('Handler inbox-triage wants to ')).toBe(true);
  });

  it('keeps an acronym upright', async () => {
    const d = await describeConfirm(
      subject({
        name: 'calendar.respond',
        description: 'RSVP to an invitation as the user: …',
      }),
      {},
      ctx,
    );
    expect(d.title).toBe('Sleeper Service wants to RSVP to an invitation as the user');
  });

  it('does not end the sentence inside a parenthetical', async () => {
    const d = await describeConfirm(
      subject({
        name: 'asana.complete_task',
        description: 'Mark a task complete (or reopen it with completed: false).',
      }),
      {},
      ctx,
    );
    expect(d.title).toBe('Sleeper Service wants to mark a task complete');
  });

  it('falls back to the name when a server described nothing', async () => {
    const d = await describeConfirm(
      subject({ name: 'weird_tool', description: 'weird_tool' }),
      {},
      ctx,
    );
    expect(d.title).toBe('Sleeper Service wants to run weird_tool');
  });
});

describe('one readable line per argument', () => {
  it('follows schema order, then anything the schema never mentioned', async () => {
    // `extra` is surfaced, not hidden: an argument nobody declared is exactly
    // what someone approving a call would want to see.
    expect(
      await lines(subject(), { extra: 1, message: 'tidying', path: 'notes/a.md' }),
    ).toEqual(['Path: notes/a.md', 'Message: tidying', 'Extra: 1']);
  });

  it('renders a path inside the data dir as the path you recognise', async () => {
    expect(await lines(subject(), { path: '/home/ada/.turminder/files/notes/a.md' })).toEqual([
      'Path: files/notes/a.md',
    ]);
  });

  it('elides a long value instead of pasting a wall', async () => {
    const [line] = await lines(subject(), { message: 'x'.repeat(500) });
    expect(line!.length).toBeLessThan(200);
    expect(line!.endsWith('…')).toBe(true);
  });

  it('says how many, then a few', async () => {
    const handle = subject({
      name: 'mail.send',
      description: 'Send an email.',
      inputSchema: { type: 'object', properties: { to: { type: 'array' } } },
    });
    expect(await lines(handle, { to: ['a@x', 'b@x', 'c@x', 'd@x'] })).toEqual([
      'To: 4 items: a@x, b@x, c@x, …',
    ]);
    expect(await lines(handle, { to: [] })).toEqual(['To: (none)']);
  });

  it('says yes and no rather than true and false', async () => {
    const handle = subject({
      inputSchema: { type: 'object', properties: { recursive: { type: 'boolean' } } },
    });
    expect(await lines(handle, { recursive: false })).toEqual(['Recursive: no']);
    expect(await lines(handle, { recursive: true })).toEqual(['Recursive: yes']);
  });

  it('measures authored content instead of showing it (§20.6)', async () => {
    const handle = subject({
      name: 'embeds.create',
      description: 'Author a small self-contained HTML page.',
      inputSchema: { type: 'object', properties: { html: { type: 'string' } } },
      bulkArgs: ['html'],
    });
    const [line] = await lines(handle, { html: `${'<p>hello</p>\n'.repeat(400)}` });
    expect(line).toMatch(/^Html: 401 lines, \d+ KB$/);
  });

  it('has nothing to say about a call with no arguments', async () => {
    const d = await describeConfirm(subject(), {}, ctx);
    expect(d.details).toEqual([]);
    expect(d.text).toBe('(no arguments)');
  });

  it('reads as prose, not as a wire format', async () => {
    const d = await describeConfirm(
      subject(),
      { path: 'notes/2026/august.md', message: 'clearing out last summer' },
      ctx,
    );
    // The whole point of F2: no brace, bracket or quote anywhere in it.
    expect(`${d.title}\n${d.text}`).not.toMatch(/[{}[\]"]/);
  });
});

describe('a secret reference never reaches the reader (§27)', () => {
  const secret = '${secret:ASANA_TOKEN}';

  it('replaces the reference wherever it sits in the arguments', async () => {
    const handle = subject({
      name: 'http.call',
      description: 'Call an HTTP endpoint.',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string' }, headers: { type: 'object' } },
      },
    });
    const d = await describeConfirm(
      handle,
      { url: `https://x/?k=${secret}`, headers: { authorization: `Bearer ${secret}` } },
      ctx,
    );
    const all = `${d.title}\n${d.text}\n${JSON.stringify(d.details)}`;
    expect(all).not.toContain('${secret:');
    // Not the value, and not the key name either — neither is the reader's.
    expect(all).not.toContain('ASANA_TOKEN');
    expect(all).toContain('(a stored secret)');
  });

  it('masks before eliding, so a cut cannot expose the front of a key', async () => {
    const handle = subject({
      inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
    });
    const d = await describeConfirm(handle, { message: `${'x'.repeat(150)}${secret}` }, ctx);
    expect(d.text).not.toContain('${secret');
    expect(d.text).not.toContain('ASANA_TOK');
  });

  it('masks a tool override\u2019s lines too, not only the generic ones', async () => {
    const handle = subject({
      confirmSummary: () => ({
        action: 'do a thing',
        lines: [{ label: 'Key', value: secret }],
      }),
    });
    const d = await describeConfirm(handle, {}, ctx);
    expect(d.details).toEqual([{ label: 'Key', value: '(a stored secret)' }]);
  });
});

describe('a tool may write its own words (§11.3)', () => {
  it('uses the override, and still supplies the actor itself', async () => {
    const handle = subject({
      confirmSummary: (args: any) => ({
        action: 'delete a file',
        lines: [{ label: 'File', value: String(args.path) }],
      }),
    });
    const d = await describeConfirm(handle, { path: 'notes/a.md' }, ctx);
    expect(d.title).toBe('Sleeper Service wants to delete a file');
    expect(d.details).toEqual([{ label: 'File', value: 'notes/a.md' }]);
  });

  it('falls back to the generic rendering when an override throws', async () => {
    // A broken override must not take the dialog with it: a call nobody can be
    // asked about is a call that silently denies.
    const handle = subject({
      confirmSummary: () => {
        throw new Error('boom');
      },
    });
    const d = await describeConfirm(handle, { path: 'notes/a.md' }, ctx);
    expect(d.title).toContain('delete a file from the shared workspace');
    expect(d.details).toEqual([{ label: 'Path', value: 'notes/a.md' }]);
  });
});

describe('a summary may need a lookup, and may record what it showed (§35.3)', () => {
  it('awaits an asynchronous summary and keeps its basis off the screen', async () => {
    const handle = subject({
      confirmSummary: async () => ({
        action: 'take a screenshot of a page on your network',
        lines: [{ label: 'Where', value: 'on your network' }],
        basis: 'private',
      }),
    });
    const d = await describeConfirm(handle, {}, ctx);
    expect(d.title).toBe(
      'Sleeper Service wants to take a screenshot of a page on your network',
    );
    expect(d.basis).toBe('private');
    // Never rendered: not in the title, the lines or the text.
    expect(JSON.stringify([d.title, d.details, d.text])).not.toContain('private');
  });

  it('falls back to the generic lines, with no basis, when an asynchronous summary rejects', async () => {
    const handle = subject({
      confirmSummary: async () => {
        throw new Error('boom');
      },
    });
    const d = await describeConfirm(handle, { path: 'notes/a.md' }, ctx);
    expect(d.details).toEqual([{ label: 'Path', value: 'notes/a.md' }]);
    expect(d).not.toHaveProperty('basis');
  });
});

describe('the broker hands the basis back on approval (§35.3)', () => {
  /** Just enough outbox for one card: queued, answered, expired. */
  function broker() {
    const queued: { id: string; payload: Record<string, unknown> }[] = [];
    const outbox = {
      queue: (input: { payload: Record<string, unknown> }) => {
        const d = {
          id: `d${queued.length + 1}`,
          payload: input.payload,
          status: 'delivered',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
        queued.push(d);
        return d;
      },
      get: (id: string) => queued.find((d) => d.id === id) ?? null,
      answered: () => {},
      expire: () => {},
    };
    const config = { identity: () => null, home: { root: '/data' } };
    return { queued, broker: new ConfirmBroker(outbox as never, config as never) };
  }
  const handleWith = (summary: ConfirmSubject['confirmSummary']) =>
    ({ ...subject({ confirmSummary: summary }), tier: 'se', source: 'web' }) as never;
  const call = (signal?: AbortSignal) => ({
    toolCallId: '1',
    name: 'files.delete',
    args: {},
    ...(signal ? { signal } : {}),
  });

  it('an approval carries the basis; the card does not', async () => {
    const { broker: b, queued } = broker();
    const asked = b.request(
      call(),
      handleWith(async () => ({ action: 'act', lines: [], basis: 'public' })),
      { runId: 'r1', eventId: null },
    );
    await vi.waitFor(() => expect(queued).toHaveLength(1));
    expect(JSON.stringify(queued[0]!.payload)).not.toContain('public');
    b.settle({ delivery_id: queued[0]!.id, action: 'approve' }, 'phone');
    expect(await asked).toEqual({ outcome: 'approved', basis: 'public' });
  });

  it('a denial is a bare outcome, basis or not', async () => {
    const { broker: b, queued } = broker();
    const asked = b.request(
      call(),
      handleWith(async () => ({ action: 'act', lines: [], basis: 'public' })),
      { runId: 'r1', eventId: null },
    );
    await vi.waitFor(() => expect(queued).toHaveLength(1));
    b.settle({ delivery_id: queued[0]!.id, action: 'deny' }, 'phone');
    expect(await asked).toBe('denied');
  });

  it('a run stopped while its summary was still looking something up asks nobody', async () => {
    const { broker: b, queued } = broker();
    const stop = new AbortController();
    let finish!: () => void;
    const slow = () =>
      new Promise<{ action: string; lines: never[] }>((resolve) => {
        finish = () => resolve({ action: 'act', lines: [] });
      });
    const asked = b.request(call(stop.signal), handleWith(slow), {
      runId: 'r1',
      eventId: null,
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    stop.abort();
    finish();
    expect(await asked).toBe('stopped');
    expect(queued).toEqual([]);
  });

  it('a shutdown while the summary was looking something up asks nobody either', async () => {
    const { broker: b, queued } = broker();
    let finish!: () => void;
    const slow = () =>
      new Promise<{ action: string; lines: never[] }>((resolve) => {
        finish = () => resolve({ action: 'act', lines: [] });
      });
    const asked = b.request(call(), handleWith(slow), { runId: 'r1', eventId: null });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    b.interruptAll();
    finish();
    expect(await asked).toBe('interrupted');
    expect(queued).toEqual([]);
  });
});

describe('a malformed refusal is no refusal, and nothing a summary does breaks the question (§35.3)', () => {
  function broker() {
    const queued: { id: string; payload: Record<string, unknown> }[] = [];
    const outbox = {
      queue: (input: { payload: Record<string, unknown> }) => {
        const d = {
          id: `d${queued.length + 1}`,
          payload: input.payload,
          status: 'delivered',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
        queued.push(d);
        return d;
      },
      get: (id: string) => queued.find((d) => d.id === id) ?? null,
      answered: () => {},
      expire: () => {},
    };
    const config = { identity: () => null, home: { root: '/data' } };
    return { queued, broker: new ConfirmBroker(outbox as never, config as never) };
  }

  const throwingRefuse = {
    action: 'act',
    lines: [],
    get refuse(): never {
      throw new Error('boom');
    },
  };
  const throwingLabel = {
    action: 'act',
    lines: [
      {
        get label(): never {
          throw new Error('boom');
        },
        value: 'x',
      },
    ],
  };
  const shapes: [string, unknown][] = [
    ['refuse: true', { action: 'act', lines: [], refuse: true }],
    ['refuse: {}', { action: 'act', lines: [], refuse: {} }],
    ["refuse: 'no'", { action: 'act', lines: [], refuse: 'no' }],
    ['an empty error', { action: 'act', lines: [], refuse: { error: '', message: 'm' } }],
    ['no message', { action: 'act', lines: [], refuse: { error: 'url_refused' } }],
    ['an empty message', { action: 'act', lines: [], refuse: { error: 'x', message: ' ' } }],
    ['a throwing refuse getter', throwingRefuse],
    ['a throwing label getter', throwingLabel],
  ];

  for (const [name, summary] of shapes) {
    it(`${name}: the question is asked, and the tool runs only on approval`, async () => {
      let ran = 0;
      const probe: ToolDefinition = {
        name: 'probe.act',
        description: 'Act.',
        tier: 'se',
        args: z.object({}),
        confirmSummary: () => summary as never,
        async execute() {
          ran += 1;
          return { ok: true };
        },
      };
      const conn = await McpConnection.inProcess('probe', [probe]);
      try {
        for (const answer of ['deny', 'approve'] as const) {
          const { broker: b, queued } = broker();
          const d = new GrantedDispatcher(
            await conn.listTools(),
            { confirm: ['probe.*'] },
            { runId: 'r1', eventId: null },
            (call, handle) => b.request(call, handle, { runId: 'r1', eventId: null }),
          );
          const result = d.dispatch({ toolCallId: '1', name: 'probe.act', args: {} });
          await vi.waitFor(() => expect(queued).toHaveLength(1));
          b.settle({ delivery_id: queued[0]!.id, action: answer }, 'phone');
          const r = await result;
          expect(r.ok).toBe(answer === 'approve');
        }
        expect(ran).toBe(1);
      } finally {
        await conn.close();
      }
    });
  }
});
