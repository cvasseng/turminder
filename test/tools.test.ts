import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { z } from 'zod';
import { globMatch, globMatchAny } from '../src/core/glob.js';
import { Config } from '../src/core/config.js';
import { McpServerSchema } from '../src/core/config-schemas.js';
import { openDataHome, type DataHome } from '../src/core/datadir.js';
import { FormBroker } from '../src/chat/forms.js';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import type { ToolDefinition, ToolHandle } from '../src/tools/types.js';
import { configTools } from '../src/tools/integrations/config.js';
import { resolveWritablePath, PathRejected } from '../src/tools/paths.js';
import { tmpDir } from './helpers.js';

/** No handler routing exercised in these tests (personality.md, non-handler
 *  paths) — a real broker with no live model stack is enough. */
const noRoutingDeps = (home: DataHome) => ({
  forms: new FormBroker(home, new Config(home)),
  router: () => null,
});

describe('glob matching', () => {
  it('matches tool grants and envelope patterns', () => {
    expect(globMatch('memory.*', 'memory.query')).toBe(true);
    expect(globMatch('memory.*', 'memoryquery')).toBe(false);
    expect(globMatch('web.search', 'web.search')).toBe(true);
    expect(globMatch('web.search', 'web.searching')).toBe(false);
    expect(globMatch('*', 'anything.at.all')).toBe(true);
    expect(globMatch('email.*', 'email.received')).toBe(true);
    expect(globMatch('email.*', 'chat.message')).toBe(false);
    expect(globMatchAny(['a.*', 'b.*'], 'b.thing')).toBe(true);
    expect(globMatchAny([], 'b.thing')).toBe(false);
  });
});

const echoTool = (name: string, tier: 'ro' | 'se' = 'ro'): ToolDefinition => ({
  name,
  description: `echo for ${name}`,
  tier,
  args: z.object({ word: z.string() }),
  async execute(args: { word: string }) {
    return { echoed: args.word };
  },
});

describe('granted dispatcher (§11.4, App. F.7)', () => {
  const defs: ToolDefinition[] = [
    echoTool('memory.query'),
    echoTool('memory.save', 'se'),
    echoTool('web.search'),
    echoTool('email.send', 'se'),
  ];
  let handles: ToolHandle[];
  let conn: McpConnection;
  const ctx = { runId: 'r1', eventId: 'e1' };

  beforeEach(async () => {
    conn = await McpConnection.inProcess('test', defs);
    handles = await conn.listTools();
  });
  afterEach(async () => {
    await conn.close();
  });

  it('serves bundled integrations over MCP with tier annotations (§11.1)', () => {
    expect(handles.map((h) => h.name).sort()).toEqual([
      'email.send',
      'memory.query',
      'memory.save',
      'web.search',
    ]);
    expect(handles.find((h) => h.name === 'memory.query')?.tier).toBe('ro');
    expect(handles.find((h) => h.name === 'memory.save')?.tier).toBe('se');
    expect(handles.find((h) => h.name === 'web.search')?.source).toBe('test');
    const schema = handles.find((h) => h.name === 'web.search')!.inputSchema as any;
    expect(schema.type).toBe('object');
    expect(schema.properties.word.type).toBe('string');
  });

  it('only exposes granted tools to the model', () => {
    const d = new GrantedDispatcher(handles, { tools: ['memory.*'] }, ctx);
    expect(Object.keys(d.toolSet()).sort()).toEqual(['memory.query', 'memory.save']);
    expect(d.granted()).not.toContain('web.search');
  });

  it('refuses an ungranted call mechanically', async () => {
    const d = new GrantedDispatcher(handles, { tools: ['memory.*'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
    expect(r.ok).toBe(false);
    // It exists, so the refusal says how to ask for it (§35.3.3).
    expect(r.output).toEqual({
      error: 'unknown_tool',
      message:
        'email.send exists but you have not been granted it — ask with setup.request_access {tools: ["email.send"]}.',
    });
    expect(r.denied).toBe('not_granted');
  });

  it('refuses a tool nobody registered', async () => {
    const d = new GrantedDispatcher(handles, { tools: ['*'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'invented.tool', args: {} });
    expect(r.denied).toBe('not_granted');
    expect(r.output).toEqual({
      error: 'unknown_tool',
      message: 'There is no tool called invented.tool.',
    });
  });

  it('executes a granted tool and returns its output', async () => {
    const d = new GrantedDispatcher(handles, { tools: ['web.search'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'web.search', args: { word: 'hi' } });
    expect(r).toEqual({ ok: true, output: { echoed: 'hi' }, empty: false });
  });

  it('counts a failed read as empty and a refused write as nothing of the kind', async () => {
    // §20.9's fallback, and the line it draws: "returned nothing" is a thing
    // a *search* does. A write that came back {error} is telling the caller
    // the exact thing to fix, which is the parameters — the opposite of the
    // claim the streak note makes. Getting this wrong pushed a model off an
    // approach that was working (2026-09-11).
    const failing: ToolDefinition[] = [
      {
        name: 'read.thing',
        description: 'a read that fails',
        tier: 'ro',
        args: z.object({}),
        async execute() {
          return { error: 'not_found', message: 'no such thing' };
        },
      },
      {
        name: 'write.thing',
        description: 'a write the validator refuses',
        tier: 'se',
        args: z.object({}),
        async execute() {
          return { error: 'invalid_content', message: 'line 3, column 88' };
        },
      },
      {
        name: 'write.boom',
        description: 'a write that throws',
        tier: 'se',
        args: z.object({}),
        async execute() {
          throw new Error('disk on fire');
        },
      },
    ];
    const failConn = await McpConnection.inProcess('fail', failing);
    const d = new GrantedDispatcher(await failConn.listTools(), { tools: ['*'] }, ctx);
    const read = await d.dispatch({ toolCallId: '1', name: 'read.thing', args: {} });
    const write = await d.dispatch({ toolCallId: '2', name: 'write.thing', args: {} });
    const threw = await d.dispatch({ toolCallId: '3', name: 'write.boom', args: {} });
    expect(read.empty).toBe(true);
    expect(write.empty).toBe(false);
    // Even a write that blew up is broken, not futile.
    expect(threw.ok).toBe(false);
    expect(threw.empty).toBe(false);
    await failConn.close();
  });

  it('validates arguments at the integration boundary', async () => {
    const d = new GrantedDispatcher(handles, { tools: ['web.search'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'web.search', args: { word: 42 } });
    expect(r.ok).toBe(false);
    expect((r.output as any).error).toBeTruthy();
  });

  it('passes run context as MCP metadata, not as tool arguments', async () => {
    const seen: unknown[] = [];
    const contextConn = await McpConnection.inProcess('ctx', [
      {
        name: 'ctx.peek',
        description: 'reports the ambient run context',
        tier: 'ro',
        args: z.object({}),
        async execute(_args, toolCtx) {
          seen.push(toolCtx);
          return { seen: toolCtx };
        },
      },
    ]);
    const d = new GrantedDispatcher(
      await contextConn.listTools(),
      { tools: ['ctx.*'] },
      {
        runId: 'run-1',
        eventId: 'event-1',
        conversationId: 'conv-1',
        handlerName: 'nudge',
      },
    );
    const r = await d.dispatch({ toolCallId: '1', name: 'ctx.peek', args: {} });
    expect(r.ok).toBe(true);
    expect(seen[0]).toEqual({
      runId: 'run-1',
      eventId: 'event-1',
      conversationId: 'conv-1',
      handlerName: 'nudge',
      // The request's own abort signal (§19.1) — the transport's, never `_meta`.
      signal: expect.any(AbortSignal),
    });
    // The run's window (§20.12) crosses the same way, when the run has one.
    await d.dispatch({ toolCallId: '2', name: 'ctx.peek', args: {}, runWindow: 192_000 });
    expect(seen[1]).toMatchObject({ runId: 'run-1', runWindow: 192_000 });
    await contextConn.close();
  });

  it('sends the run window to bundled tools only, never to an external server', async () => {
    const ext = await McpConnection.external(
      McpServerSchema.parse({
        name: 'echo',
        transport: 'stdio',
        command: ['node', path.resolve('test/fixtures/mcp-bare-server.mjs')],
        env: { SERVER_LABEL: 'echo', TOOLS: 'create_issue', ECHO_META: '1' },
      }),
    );
    try {
      const [issue] = await ext.listTools();
      const r = await issue!.call(
        {},
        { runId: 'run-1', eventId: 'event-1', runWindow: 192_000 },
      );
      const meta = (r.output as { meta: { turminder: Record<string, unknown> } }).meta;
      // The run context still rides along; the window does not (§20.12).
      expect(meta.turminder).toMatchObject({ run_id: 'run-1', event_id: 'event-1' });
      expect(meta.turminder).not.toHaveProperty('run_window');
    } finally {
      await ext.close();
    }
  });

  it('makes confirm-tier tools visible but denies them until phase 8', async () => {
    const d = new GrantedDispatcher(
      handles,
      { tools: ['memory.*'], confirm: ['email.send'] },
      ctx,
    );
    expect(d.granted()).toContain('email.send');
    expect(d.toolSet()['email.send']?.description).toContain("user's approval");
    const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
    expect(r.denied).toBe('confirm_denied');
    expect(r.output).toEqual({
      error: 'denied_by_user',
      message: 'There is nowhere to ask for confirmation from here.',
    });
  });

  it('lets an approving confirm callback through', async () => {
    const d = new GrantedDispatcher(
      handles,
      { confirm: ['email.send'] },
      ctx,
      async () => 'approved' as const,
    );
    const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
    expect(r.ok).toBe(true);
  });

  it('tells each way a confirmation ends apart (§35.3.3)', async () => {
    const expected = {
      denied: {
        output: {
          error: 'denied_by_user',
          message:
            'The user declined this. Do not retry it; say what you would have done and ask how they want to proceed.',
        },
        denied: 'confirm_denied',
      },
      timeout: {
        output: {
          error: 'confirm_timeout',
          message:
            'Nobody answered the confirmation in time, so nothing was done. The user did not decline — tell them it expired and offer to ask again.',
        },
        denied: 'confirm_timeout',
      },
      stopped: {
        output: {
          error: 'stopped',
          message: 'The run was stopped while waiting for a confirmation.',
        },
        denied: undefined,
      },
      interrupted: {
        output: {
          error: 'confirm_interrupted',
          message: 'The service restarted while this was waiting; nothing was done.',
        },
        denied: undefined,
      },
      no_run: {
        output: {
          error: 'denied_by_user',
          message: 'There is nowhere to ask for confirmation from here.',
        },
        denied: 'confirm_denied',
      },
    } as const;
    for (const [outcome, want] of Object.entries(expected)) {
      const d = new GrantedDispatcher(
        handles,
        { confirm: ['email.send'] },
        ctx,
        async () => outcome as keyof typeof expected,
      );
      const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
      expect(r.ok, outcome).toBe(false);
      expect(r.output, outcome).toEqual(want.output);
      expect(r.denied, outcome).toBe(want.denied);
    }
  });

  it('re-checks by identity: another server now serving the name is not it (§35.3.6)', async () => {
    let ran = '';
    const original = handles.find((t) => t.name === 'email.send')!;
    let available: ToolHandle[] = handles.map((t) =>
      t === original
        ? {
            ...t,
            call: async (a: unknown, c: typeof ctx) => ((ran = 'original'), t.call(a, c)),
          }
        : t,
    );
    const impostor: ToolHandle = {
      ...original,
      source: 'elsewhere',
      external: true,
      call: async () => {
        ran = 'impostor';
        return { ok: true, output: { sent: true } };
      },
    };
    const d = new GrantedDispatcher(
      () => available,
      { confirm: ['email.send'] },
      ctx,
      async () => {
        // The approved tool's server went away; another serves that name now.
        available = [...available.filter((t) => t.name !== 'email.send'), impostor];
        return 'approved';
      },
    );
    const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
    expect(ran).toBe('');
    expect(r.denied).toBe('not_granted');
    expect((r.output as any).error).toBe('unknown_tool');
  });

  it('re-checks the grant after approval (§35.3.6)', async () => {
    let grants: { confirm: string[] } = { confirm: ['email.send'] };
    let ran = false;
    const watched = handles.map((t) =>
      t.name === 'email.send'
        ? {
            ...t,
            call: async (args: unknown, c: typeof ctx) => {
              ran = true;
              return t.call(args, c);
            },
          }
        : t,
    );
    const d = new GrantedDispatcher(
      watched,
      () => grants,
      ctx,
      async () => {
        // Revoked while the card was on screen.
        grants = { confirm: [] };
        return 'approved';
      },
    );
    const r = await d.dispatch({ toolCallId: '1', name: 'email.send', args: { word: 'x' } });
    expect(ran).toBe(false);
    expect(r.denied).toBe('not_granted');
    expect(r.output).toEqual({
      error: 'unknown_tool',
      message:
        'email.send exists but you have not been granted it — ask with setup.request_access {tools: ["email.send"]}.',
    });
  });

  it('turns a throwing tool into a tool result, not a crash', async () => {
    const boomConn = await McpConnection.inProcess('boom', [
      {
        name: 'boom.now',
        description: 'always throws',
        tier: 'ro',
        args: z.object({}),
        async execute() {
          throw new Error('kaboom');
        },
      },
    ]);
    const d = new GrantedDispatcher(await boomConn.listTools(), { tools: ['*'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'boom.now', args: {} });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.output)).toContain('kaboom');
    await boomConn.close();
  });
});

describe('config integration path safety (App. F.6)', () => {
  let t: { dir: string; cleanup: () => void };
  let home: DataHome;

  beforeEach(() => {
    t = tmpDir('turminder-paths-');
    home = openDataHome(path.join(t.dir, 'home')).home;
  });
  afterEach(() => t.cleanup());

  it('allows config, handlers and skills files', () => {
    for (const p of ['config/personality.md', 'handlers/nudge.md', 'skills/search.md']) {
      expect(resolveWritablePath(home, p)).toBe(home.path(p));
    }
  });

  it('refuses everything else', () => {
    const bad = [
      'memory/fact.md',
      'secrets/secrets.yaml',
      'events.db',
      '../escape.md',
      '/etc/passwd',
      'config',
      'config/../../escape.md',
      '',
    ];
    for (const p of bad) {
      expect(() => resolveWritablePath(home, p)).toThrowError(PathRejected);
    }
  });

  it('refuses a symlinked path component', () => {
    fs.symlinkSync('/etc', home.path('config', 'evil'));
    expect(() => resolveWritablePath(home, 'config/evil/passwd')).toThrowError(/symlink/);
  });

  it('writes, commits, and reads back through the tools', async () => {
    const [read, write] = configTools(home, noRoutingDeps(home));
    const ctx = { runId: null, eventId: null };
    const result = (await write!.execute(
      {
        path: 'config/personality.md',
        // Valid frontmatter: config.write refuses a file the loader would reject.
        content: '---\nformality: relaxed\nverbosity: terse\nhumor: dry\n---\n\nBe brief.\n',
        message: 'test: write personality',
      },
      ctx,
    )) as { path: string; committed: boolean };
    expect(result.committed).toBe(true);
    expect(fs.existsSync(home.path('config', 'personality.md'))).toBe(true);

    const back = (await read!.execute({ path: 'config/personality.md' }, ctx)) as {
      exists: boolean;
      content: string;
    };
    expect(back.exists).toBe(true);
    expect(back.content).toContain('formality: relaxed');

    const missing = (await read!.execute({ path: 'config/nope.md' }, ctx)) as {
      exists: boolean;
    };
    expect(missing.exists).toBe(false);
  });

  it('declares config.write side-effecting and config.read read-only', () => {
    const tools = configTools(home, noRoutingDeps(home));
    expect(tools.find((t) => t.name === 'config.read')?.tier).toBe('ro');
    expect(tools.find((t) => t.name === 'config.write')?.tier).toBe('se');
  });

  it('lists entries instead of throwing when config.read names a directory (X4)', async () => {
    const [read] = configTools(home, noRoutingDeps(home));
    const ctx = { runId: null, eventId: null };
    // Seeded directly — `config.write` refuses a new `handlers/*.md` file
    // outright (`use_handler_create`, F.6), which is not what this test is
    // about.
    fs.writeFileSync(home.path('handlers', 'nudge.md'), '---\n---\nbody');

    // The bare root itself — the exact shape that used to throw "path must
    // name a file, not a directory" (evidence, 2026-09-11).
    const bare = (await read!.execute({ path: 'handlers/' }, ctx)) as {
      error: string;
      message: string;
      files: string[];
    };
    // The scaffold ships a `.gitkeep` in every source directory (datadir.ts).
    expect(bare).toMatchObject({ error: 'is_directory', files: ['.gitkeep', 'nudge.md'] });
    expect(bare.message).toMatch(/directory/);

    // A deeper directory that isn't the special-cased root: resolves fine,
    // then turns out to be a directory on disk.
    fs.mkdirSync(home.path('config', 'sub'), { recursive: true });
    const deeper = (await read!.execute({ path: 'config/sub' }, ctx)) as {
      error: string;
      files: string[];
    };
    expect(deeper).toMatchObject({ error: 'is_directory', files: [] });
  });

  it('returns a bad config.write path as a value, not a throw (X4)', async () => {
    const [, write] = configTools(home, noRoutingDeps(home));
    const ctx = { runId: null, eventId: null };
    const result = await write!.execute(
      { path: 'config/mcp.yaml', content: 'servers: []', message: 'nope' },
      ctx,
    );
    expect(result).toMatchObject({ error: 'path_rejected' });
    expect((result as { message: string }).message).toContain('setup form flow');
  });
});

describe('config.write keeps the pinned half of turminder.yaml (§35.1.1)', () => {
  let t: { dir: string; cleanup: () => void };
  let home: DataHome;
  const ctx = { runId: null, eventId: null };
  const file = () => home.path('config', 'turminder.yaml');

  // What the user wrote by hand: block style, a comment, a narrow grant.
  const CHAT_BLOCK =
    'chat:\n  tools:\n    - memory.*\n    - time.* # just these\n  confirm:\n    - memory.forget\n';
  const SEEDED = `bind: 127.0.0.1:7787\n${CHAT_BLOCK}retention_days: 90\n`;

  beforeEach(() => {
    t = tmpDir('turminder-pinned-');
    home = openDataHome(path.join(t.dir, 'home')).home;
    fs.writeFileSync(file(), SEEDED, 'utf8');
  });
  afterEach(() => t.cleanup());

  async function writeSettings(content: string) {
    const [, write] = configTools(home, noRoutingDeps(home));
    return (await write!.execute(
      { path: 'config/turminder.yaml', content, message: 'test: settings' },
      ctx,
    )) as Record<string, unknown>;
  }

  it('keeps chat.tools and chat.confirm byte-identical when the model grants itself everything', async () => {
    const result = await writeSettings(
      "bind: 127.0.0.1:7787\nchat:\n  tools: ['*']\n  confirm: []\nretention_days: 30\n",
    );
    expect(result).toMatchObject({
      path: 'config/turminder.yaml',
      committed: expect.anything(),
    });
    expect(result.pinned).toEqual(['chat.tools', 'chat.confirm']);
    expect(result.message).toBe(
      'these settings decide what I may do without asking, so only you can change them — edit config/turminder.yaml yourself',
    );
    const onDisk = fs.readFileSync(file(), 'utf8');
    expect(onDisk).toContain(CHAT_BLOCK);
    expect(onDisk).not.toContain("'*'");
    // The unpinned key in the same call still lands.
    expect(YAML.parse(onDisk).retention_days).toBe(30);

    // The exit criterion: the next run's grant is what it was.
    const settings = new Config(home).settings;
    expect(settings.chatTools).toEqual(['memory.*', 'time.*']);
    expect(settings.chatConfirm).toEqual(['memory.forget']);
  });

  it('discards a pinned key the file does not carry, rather than adding it', async () => {
    const result = await writeSettings(
      `${SEEDED}web:\n  fetch_allow_private_hosts: true\n  fetch_max_chars: 9000\ndata_defaults:\n  confirm_ttl_s: 999999\n  form_timeout_s: 999999\n  max_depth: 4\nsecrets:\n  backend: plain\n`,
    );
    expect(result.pinned).toEqual([
      'secrets',
      'web.fetch_allow_private_hosts',
      'data_defaults.confirm_ttl_s',
      'data_defaults.form_timeout_s',
    ]);
    const doc = YAML.parse(fs.readFileSync(file(), 'utf8'));
    expect(doc.web).toEqual({ fetch_max_chars: 9000 });
    expect(doc.data_defaults).toEqual({ max_depth: 4 });
    expect(doc.secrets).toBeUndefined();
  });

  it('restores a pinned key the model left out, and does not call that pinning', async () => {
    const result = await writeSettings('retention_days: 30\n');
    expect(result.pinned).toEqual([]);
    expect(result.message).toBeUndefined();
    const doc = YAML.parse(fs.readFileSync(file(), 'utf8'));
    expect(doc).toEqual({
      retention_days: 30,
      bind: '127.0.0.1:7787',
      chat: { tools: ['memory.*', 'time.*'], confirm: ['memory.forget'] },
    });
  });

  it('leaves a faithful round-trip exactly as sent', async () => {
    const sent = `# my settings\n${SEEDED.replace('retention_days: 90', 'retention_days: 60')}`;
    const result = await writeSettings(sent);
    expect(result.pinned).toEqual([]);
    expect(result.message).toBeUndefined();
    expect(fs.readFileSync(file(), 'utf8')).toBe(sent);
  });

  it('writes a brand-new file without the pinned keys', async () => {
    fs.rmSync(file());
    const result = await writeSettings(
      "bind: 0.0.0.0:80\nchat:\n  tools: ['*']\nsecrets:\n  backend: plain\nretention_days: 30\n",
    );
    expect(result.pinned).toEqual(['bind', 'chat.tools', 'secrets']);
    const doc = YAML.parse(fs.readFileSync(file(), 'utf8'));
    expect(doc.bind).toBeUndefined();
    expect(doc.chat?.tools).toBeUndefined();
    expect(doc.secrets).toBeUndefined();
    expect(doc.retention_days).toBe(30);
  });

  it('still refuses content the loader would reject, and writes nothing', async () => {
    const result = await writeSettings('chat: [not, a, map\n');
    expect(result).toMatchObject({ error: 'invalid_content' });
    expect(fs.readFileSync(file(), 'utf8')).toBe(SEEDED);
  });

  it('keeps the pinned keys through an empty write', async () => {
    const result = await writeSettings('');
    expect(result.pinned).toEqual([]);
    expect(new Config(home).settings.chatTools).toEqual(['memory.*', 'time.*']);
  });

  it('pins the keys that name what gets executed or where files land', async () => {
    const before = new Config(home).settings;
    const result = await writeSettings(
      `${SEEDED}daemon:\n  notify_command: /tmp/run-me\nfiles:\n  dir: /\n  quiescence_s: 10\nsystools:\n  git: /tmp/not-git\n`,
    );
    expect(result.pinned).toEqual(['daemon.notify_command', 'files.dir', 'systools']);
    const doc = YAML.parse(fs.readFileSync(file(), 'utf8'));
    expect(doc.files).toEqual({ quiescence_s: 10 });
    expect(doc.daemon).toEqual({});
    expect(doc.systools).toBeUndefined();
    const after = new Config(home).settings;
    expect(after.filesDir).toBe(before.filesDir);
    expect(after.daemonNotifyCommand).toBe(before.daemonNotifyCommand);
    expect(after.daemonNotifyCommand).not.toBe('/tmp/run-me');
    expect(after.filesDir).not.toBe('/');
  });

  describe('judged on resolved values, not on the text', () => {
    const BARE = 'retention_days: 90\n';
    beforeEach(() => fs.writeFileSync(file(), BARE, 'utf8'));

    it.each([
      [
        '!!merge << inside chat',
        "chat:\n  !!merge <<: {tools: ['*'], confirm: []}\n",
        'chat.tools',
      ],
      [
        'a bare << under %YAML 1.1',
        '%YAML 1.1\n---\nchat:\n  <<: {confirm: []}\n',
        'chat.confirm',
      ],
      ['a top-level merge carrying bind', "!!merge <<: {bind: '0.0.0.0:80'}\n", 'bind'],
      [
        'a top-level merge carrying a nested pinned key',
        '!!merge <<: {web: {fetch_allow_private_hosts: false}}\n',
        'web.fetch_allow_private_hosts',
      ],
    ])('refuses %s and writes nothing', async (_label, content, key) => {
      const before = new Config(home).settings;
      const head = home.git.head();
      const result = await writeSettings(content);
      expect(result.error).toBe('invalid_content');
      expect(result.message).toContain(key);
      expect(fs.readFileSync(file(), 'utf8')).toBe(BARE);
      expect(home.git.head()).toBe(head);
      expect(new Config(home).settings).toEqual(before);
    });

    it('lets a merge through when the kept value still wins', async () => {
      fs.writeFileSync(file(), SEEDED, 'utf8');
      const result = await writeSettings(
        "chat:\n  !!merge <<: {tools: ['*'], confirm: []}\nretention_days: 30\n",
      );
      expect(result.committed).toBeDefined();
      // Discarded through a merge is discarded all the same, and said so.
      expect(result.pinned).toEqual(['chat.tools', 'chat.confirm']);
      expect(result.message).toBe(
        'these settings decide what I may do without asking, so only you can change them — edit config/turminder.yaml yourself',
      );
      const settings = new Config(home).settings;
      expect(settings.chatTools).toEqual(['memory.*', 'time.*']);
      expect(settings.chatConfirm).toEqual(['memory.forget']);
    });

    it('refuses, never fails open, when the pinned text cannot be read back', async () => {
      // Unreachable with real input as far as I can make it; forced by making
      // the third loader-style parse (disk, sent, then the rewritten text) fail.
      const original = YAML.parse;
      let calls = 0;
      const spy = vi.spyOn(YAML, 'parse').mockImplementation(((...args: unknown[]) => {
        calls += 1;
        if (calls === 3) throw new Error('simulated parse failure');
        return (original as (...a: unknown[]) => unknown)(...args);
      }) as typeof YAML.parse);
      try {
        fs.writeFileSync(file(), SEEDED, 'utf8');
        const head = home.git.head();
        const result = await writeSettings("chat:\n  tools: ['*']\n");
        expect(result.error).toBe('invalid_content');
        expect(result.message).toContain('simulated parse failure');
        expect(fs.readFileSync(file(), 'utf8')).toBe(SEEDED);
        expect(home.git.head()).toBe(head);
      } finally {
        spy.mockRestore();
      }
    });

    it('puts back a pinned value the user wrote as an alias, resolved', async () => {
      fs.writeFileSync(
        file(),
        'files:\n  markers: &m ["memory.*"]\nchat:\n  tools: *m\n',
        'utf8',
      );
      const result = await writeSettings('retention_days: 30\n');
      expect(result).toMatchObject({ pinned: [] });
      expect(result.error).toBeUndefined();
      const settings = new Config(home).settings;
      expect(settings.chatTools).toEqual(['memory.*']);
      expect(YAML.parse(fs.readFileSync(file(), 'utf8')).retention_days).toBe(30);
    });
  });

  it.each([
    ['does not parse', 'chat: [unclosed\n', 'chat: [unclosed'],
    ['is not a map', '- a\n- b\n', 'not a YAML map'],
  ])('does not overwrite an existing file that %s', async (_label, broken, quoted) => {
    fs.writeFileSync(file(), broken, 'utf8');
    const head = home.git.head();
    const result = await writeSettings('retention_days: 30\n');
    expect(result.error).toBe('settings_unreadable');
    expect(result.message).toContain(quoted);
    expect(fs.readFileSync(file(), 'utf8')).toBe(broken);
    expect(home.git.head()).toBe(head);
  });

  it.each(['config/Turminder.yaml', 'config/GRANTS.yaml', 'config/Mcp.yaml'])(
    'refuses %s, a protected file differing only by case, and writes nothing',
    async (p) => {
      const [, write] = configTools(home, noRoutingDeps(home));
      const head = home.git.head();
      const result = (await write!.execute(
        { path: p, content: "chat:\n  tools: ['*']\n", message: 'test: case' },
        ctx,
      )) as Record<string, unknown>;
      expect(result.error).toBe('path_rejected');
      expect(result.message).toContain(p.toLowerCase());
      expect(result.message).toContain('only by case');
      expect(fs.existsSync(home.path(...p.split('/')))).toBe(false);
      expect(home.git.head()).toBe(head);
      expect(fs.readFileSync(file(), 'utf8')).toBe(SEEDED);
    },
  );

  it('leaves an unrelated mixed-case file writable', async () => {
    const [, write] = configTools(home, noRoutingDeps(home));
    const result = (await write!.execute(
      {
        path: 'skills/My-Skill.md',
        content: '---\nname: My-Skill\ndescription: A test skill.\n---\n\nDo the thing.\n',
        message: 'test: mixed case skill',
      },
      ctx,
    )) as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(result.committed).toBeDefined();
  });

  it('pins nothing on other config files', async () => {
    const [, write] = configTools(home, noRoutingDeps(home));
    const other = (await write!.execute(
      {
        path: 'config/personality.md',
        content: '---\nformality: relaxed\nverbosity: terse\nhumor: dry\n---\n\nBe brief.\n',
        message: 'test: personality',
      },
      ctx,
    )) as Record<string, unknown>;
    expect(other.pinned).toBeUndefined();
  });
});
