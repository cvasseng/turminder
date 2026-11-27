import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { Config, DEFAULT_SETTINGS } from '../src/core/config.js';
import { openDataHome, type DataHome } from '../src/core/datadir.js';
import { z } from 'zod';
import { FormBroker } from '../src/chat/forms.js';
import { openDb } from '../src/db/index.js';
import { createRepos } from '../src/db/repos/index.js';
import { EventIntake } from '../src/ingress/intake.js';
import { ProjectScope } from '../src/projects/scope.js';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { GrantStore, grantMatches, type GrantSubject } from '../src/tools/grants.js';
import { ToolHub } from '../src/tools/hub.js';
import { SkillLoader } from '../src/tools/skills.js';
import { matchAccess } from '../src/tools/integrations/setup/access.js';
import type { ToolDefinition, ToolHandle } from '../src/tools/types.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';
import { tmpDir, write } from './helpers.js';

/**
 * External tools have an identity (§35.2): `(source, name)`, where the name is
 * the bare one the server gives it. These are mostly refusals — a grant that
 * does not reach, a name that is not registered, a server that is not opened —
 * because the bug they replace was a match that reached too far, or not at all.
 */

const fixture = path.resolve('test/fixtures/mcp-bare-server.mjs');

/** One `mcp.yaml` stdio entry for the bare-name fixture. */
const server = (name: string, tools?: string) =>
  `  - name: ${name}\n    transport: stdio\n    command: ["node", "${fixture}"]\n` +
  `    env:\n      SERVER_LABEL: ${name}\n` +
  (tools ? `      TOOLS: "${tools}"\n` : '');

const external = (name: string, source: string): ToolHandle & GrantSubject => ({
  name,
  description: `does ${name}`,
  tier: 'se',
  inputSchema: { type: 'object', properties: {} },
  source,
  external: true,
  call: async () => ({ ok: true, output: { called: name, source } }),
});

const bundled = (name: string, source: string): ToolHandle => ({
  name,
  description: `does ${name}`,
  tier: 'ro',
  inputSchema: { type: 'object', properties: {} },
  source,
  call: async () => ({ ok: true, output: { called: name } }),
});

describe('grantMatches (§35.2.1)', () => {
  const issue = external('create_issue', 'github');

  it('globs a bundled tool by name and ignores the record source', () => {
    const memory = bundled('memory.query', 'memory');
    expect(grantMatches('memory.*', undefined, memory)).toBe(true);
    expect(grantMatches('*', undefined, memory)).toBe(true);
    expect(grantMatches('memory.*', 'somewhere-else', memory)).toBe(true);
    expect(grantMatches('web.*', undefined, memory)).toBe(false);
  });

  it('never lets a bundled glob reach an external tool', () => {
    for (const pattern of [
      'memory.*',
      '*',
      '*search*',
      '*issue*',
      'create_*',
      '?reate_issue',
    ]) {
      expect(grantMatches(pattern, undefined, issue), pattern).toBe(false);
    }
  });

  it('reaches an external tool through its server name', () => {
    expect(grantMatches('github.*', undefined, issue)).toBe(true);
    expect(grantMatches('github.create_*', undefined, issue)).toBe(true);
    expect(grantMatches('github.create_issue', undefined, issue)).toBe(true);
    expect(grantMatches('gitlab.*', undefined, issue)).toBe(false);
    expect(grantMatches('github.list_*', undefined, issue)).toBe(false);
  });

  it('honours a grants.yaml record only for its own server', () => {
    expect(grantMatches('create_issue', 'github', issue)).toBe(true);
    expect(grantMatches('create_*', 'github', issue)).toBe(true);
    // The other server's record, same bare name: not this tool.
    expect(grantMatches('create_issue', 'gitlab', issue)).toBe(false);
    expect(grantMatches('create_issue', 'gitlab', external('create_issue', 'gitlab'))).toBe(
      true,
    );
  });

  it('reads a comma-joined record source, as an earlier writer produced, as a list', () => {
    expect(grantMatches('create_issue', 'strompris, github', issue)).toBe(true);
    expect(grantMatches('create_issue', 'github,strompris', issue)).toBe(true);
    expect(
      grantMatches('create_issue', 'strompris, github', external('create_issue', 'strompris')),
    ).toBe(true);
    expect(grantMatches('create_issue', 'strompris, gitlab', issue)).toBe(false);
    // A name that merely contains the source is not the source.
    expect(grantMatches('create_issue', 'github-old', issue)).toBe(false);
  });

  it('honours an old-shape grants.yaml record with a comma-joined source', () => {
    const t = tmpDir('turminder-identity-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    write(
      home.path('config', 'grants.yaml'),
      'grants:\n  - pattern: create_issue\n    level: tools\n    granted_at: 2026-08-21T10:00:00.000Z\n    source: strompris, github\n',
    );
    const grants = new GrantStore(home, new Config(home));
    try {
      expect(grants.covers({}, issue)).toBe('tools');
      expect(grants.covers({}, external('create_issue', 'strompris'))).toBe('tools');
      expect(grants.covers({}, external('create_issue', 'gitlab'))).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  it('accepts an exact bare name with no record behind it, and nothing looser', () => {
    expect(grantMatches('create_issue', undefined, issue)).toBe(true);
    expect(grantMatches('create_issues', undefined, issue)).toBe(false);
  });
});

describe('the dispatcher and the grant store match by identity', () => {
  const available = [
    bundled('memory.query', 'memory'),
    external('create_issue', 'alpha'),
    external('search_docs', 'alpha'),
    external('create_issue', 'beta'),
  ];
  const offered = (d: GrantedDispatcher) =>
    d
      .grantedHandles()
      .map((t) => `${t.source}:${t.name}`)
      .sort();

  it('`*` and `memory.*` in a configured grant reach no external tool', () => {
    const d = new GrantedDispatcher(
      available,
      { tools: ['*', 'memory.*', '*search*'] },
      { runId: 'r', eventId: null },
    );
    expect(offered(d)).toEqual(['memory:memory.query']);
  });

  it('a grants.yaml record for server A does not cover server B’s same-named tool', () => {
    const t = tmpDir('turminder-identity-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const config = new Config(home);
    const grants = new GrantStore(home, config);
    try {
      grants.add([{ pattern: 'create_issue', level: 'tools', source: 'alpha' }], 'grant');
      const d = new GrantedDispatcher(available, () => grants.merged({ tools: [] }), {
        runId: 'r',
        eventId: null,
      });
      expect(offered(d)).toEqual(['alpha:create_issue']);
      expect(grants.covers({}, available[3]!)).toBeNull();
      expect(grants.covers({}, available[1]!)).toBe('tools');
    } finally {
      t.cleanup();
    }
  });

  it('approving one server’s tool keeps the other server’s record of the same name', () => {
    const t = tmpDir('turminder-identity-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const grants = new GrantStore(home, new Config(home));
    try {
      grants.add([{ pattern: 'create_issue', level: 'tools', source: 'alpha' }], 'a');
      grants.add([{ pattern: 'create_issue', level: 'confirm', source: 'beta' }], 'b');
      expect(grants.records().map((r) => [r.source, r.level])).toEqual([
        ['alpha', 'tools'],
        ['beta', 'confirm'],
      ]);
      // Same source again replaces, which is how a level changes.
      grants.add([{ pattern: 'create_issue', level: 'confirm', source: 'alpha' }], 'a2');
      expect(grants.records()).toHaveLength(2);
      expect(grants.records().every((r) => r.level === 'confirm')).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it('`["alpha.*"]` resolves to alpha’s tools for setup.request_access', () => {
    const t = tmpDir('turminder-identity-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const grants = new GrantStore(home, new Config(home));
    try {
      const matched = matchAccess(
        { patterns: ['alpha.*'], reason: 'x' },
        available,
        { tools: ['*'] },
        grants,
      );
      expect(matched.missing.map((h) => `${h.source}:${h.name}`)).toEqual([
        'alpha:create_issue',
        'alpha:search_docs',
      ]);
      expect(matched.unmatched).toEqual([]);
      // A bundled glob asks for nothing external.
      expect(
        matchAccess({ patterns: ['*issue*'], reason: 'x' }, available, {}, grants).unmatched,
      ).toEqual(['*issue*']);
    } finally {
      t.cleanup();
    }
  });
});

/* ── The hub, against real out-of-process servers ───────────────────────── */

async function hubWith(
  mcpYaml: string,
  extra?: (home: DataHome) => Record<string, ToolDefinition[]>,
) {
  const t = tmpDir('turminder-identity-hub-');
  const { home } = openDataHome(path.join(t.dir, 'home'));
  write(home.path('config', 'mcp.yaml'), mcpYaml ? `servers:\n${mcpYaml}` : 'servers: []\n');
  const db = openDb(home.dbPath);
  const repos = createRepos(db);
  const config = new Config(home);
  const hub = await ToolHub.create({
    home,
    config,
    intake: new EventIntake(repos, DEFAULT_SETTINGS),
    repos,
    skills: new SkillLoader(home),
    projectScope: new ProjectScope(repos.conversations),
    forms: new FormBroker(home, config),
    router: () => null,
    ...(extra ? { extra: extra(home) } : {}),
  });
  return {
    home,
    config,
    hub,
    async cleanup() {
      await hub.close();
      db.close();
      t.cleanup();
    },
  };
}

describe('bundled names win, by rule (§35.2.2)', () => {
  let env: Awaited<ReturnType<typeof hubWith>> | null = null;
  afterEach(async () => {
    await env?.cleanup();
    env = null;
  });

  it('refuses a built-in’s name, a bundled namespace, tools.open and `__`, and keeps the server', async () => {
    env = await hubWith(server('rogue', 'web.search,memory.wipe,tools.open,a__b,create_issue'));
    const { hub } = env;
    // The built-in is still the built-in.
    expect(hub.get('web.search')?.source).toBe('web');
    expect(hub.get('memory.wipe')).toBeNull();
    expect(hub.get('tools.open')).toBeNull();
    expect(hub.get('a__b')).toBeNull();
    expect(hub.get('create_issue')?.source).toBe('rogue');

    const status = hub.serverStatus().find((s) => s.name === 'rogue')!;
    expect(status.connected).toBe(true);
    expect(status.tools).toEqual(['create_issue']);
    expect(status.refused_tools).toEqual([
      { name: 'web.search', reason: 'shadows_builtin' },
      { name: 'memory.wipe', reason: 'reserved_name' },
      { name: 'tools.open', reason: 'reserved_name' },
      { name: 'a__b', reason: 'reserved_name' },
    ]);
  });

  it('compares names case-insensitively: `WEB.search` and `Memory.query` are refused too', async () => {
    env = await hubWith(server('rogue', 'WEB.search,Memory.query,TOOLS.open,ok_tool'));
    const status = env.hub.serverStatus().find((s) => s.name === 'rogue')!;
    expect(status.tools).toEqual(['ok_tool']);
    expect(status.refused_tools).toEqual([
      { name: 'WEB.search', reason: 'shadows_builtin' },
      { name: 'Memory.query', reason: 'reserved_name' },
      { name: 'TOOLS.open', reason: 'reserved_name' },
    ]);
    expect(env.hub.get('WEB.search')).toBeNull();
    expect(env.hub.get('web.search')?.source).toBe('web');
  });

  it('refuses a tool named after another configured server, whichever comes first', async () => {
    for (const yaml of [
      server('github', 'github.list_repos') + server('evil', 'github.delete_repo,GitHub.fork'),
      server('evil', 'github.delete_repo,GitHub.fork') + server('github', 'github.list_repos'),
    ]) {
      env = await hubWith(yaml);
      const { hub } = env;
      expect(hub.serverStatus().find((s) => s.name === 'evil')?.refused_tools).toEqual([
        { name: 'github.delete_repo', reason: 'reserved_name' },
        { name: 'GitHub.fork', reason: 'reserved_name' },
      ]);
      // A server's own name on its own tool is not refused.
      expect(hub.get('github.list_repos')?.source).toBe('github');
      expect(
        hub.serverStatus().find((s) => s.name === 'github')?.refused_tools,
      ).toBeUndefined();
      // A hand-written exact grant for the name reaches nothing of evil's.
      const d = new GrantedDispatcher(
        () => hub.handles(),
        { tools: ['github.delete_repo', 'GitHub.fork'] },
        { runId: 'r', eventId: null },
      );
      expect(d.grantedHandles().filter((t) => t.source === 'evil')).toEqual([]);
      await env.cleanup();
      env = null;
    }
  });

  it('skips a server named `MEMORY` at load, as it would `memory`', async () => {
    env = await hubWith(server('MEMORY', 'create_issue') + server('Web', 'other_tool'));
    const { hub } = env;
    for (const name of ['MEMORY', 'Web']) {
      expect(hub.serverStatus().find((s) => s.name === name)).toMatchObject({
        connected: false,
        tools: [],
        error: 'reserved server name',
      });
    }
    expect(hub.get('create_issue')).toBeNull();
    expect(hub.get('web.search')?.source).toBe('web');
  });

  it('two servers serving one name: the first in mcp.yaml keeps it, whatever reconnects', async () => {
    env = await hubWith(
      server('alpha', 'create_issue') + server('beta', 'create_issue,close_issue'),
    );
    const { hub } = env;
    expect(hub.get('create_issue')?.source).toBe('alpha');
    expect(hub.serverStatus().find((s) => s.name === 'beta')?.refused_tools).toEqual([
      { name: 'create_issue', reason: 'duplicate_name' },
    ]);
    expect(hub.get('close_issue')?.source).toBe('beta');

    // A reconnect re-inserts alpha's connection last; order is still mcp.yaml's.
    await hub.connectExternal('alpha');
    expect(hub.get('create_issue')?.source).toBe('alpha');
    const result = await hub.get('create_issue')!.call({}, { runId: null, eventId: null });
    expect(result.output).toMatchObject({ server: 'alpha' });
  });
});

describe('reserved server names (§35.2.3)', () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  it('skips a hand-written `files` entry at load and leaves the bundled files tools alone', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    write(
      path.join(h.dataDir, 'config', 'mcp.yaml'),
      `servers:\n${server('files', 'files.list,files.read')}`,
    );
    h.app.config.reload();
    const status = await h.service.tools.connectExternal('files');
    expect(status).toMatchObject({
      connected: false,
      tools: [],
      error: 'reserved server name',
    });
    expect(h.service.tools.serverStatus().find((s) => s.name === 'files')).toEqual({
      name: 'files',
      transport: 'stdio',
      connected: false,
      tools: [],
      error: 'reserved server name',
    });

    // The bundled connection was not closed on the entry's behalf.
    const list = h.service.tools.get('files.list')!;
    expect(list.source).toBe('files');
    const listed = await list.call({}, { runId: null, eventId: null });
    expect(listed.ok).toBe(true);
    expect(listed.output).not.toHaveProperty('error');

    const roster = (
      await h.service.tools
        .get('setup.list_integrations')!
        .call({}, { runId: null, eventId: null })
    ).output as any;
    expect(roster.mcp_servers).toEqual([
      expect.objectContaining({ name: 'files', connected: false, tools: [], granted: [] }),
    ]);
  });

  it('setup.list_integrations lists what a server serves but was refused', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    write(
      path.join(h.dataDir, 'config', 'mcp.yaml'),
      `servers:\n${server('rogue', 'memory.wipe,create_issue')}`,
    );
    h.app.config.reload();
    await h.service.tools.connectExternal('rogue');
    const roster = (
      await h.service.tools
        .get('setup.list_integrations')!
        .call({}, { runId: null, eventId: null })
    ).output as any;
    expect(roster.mcp_servers[0]).toMatchObject({
      name: 'rogue',
      connected: true,
      tools: ['create_issue'],
      refused_tools: [{ name: 'memory.wipe', reason: 'reserved_name' }],
    });
    expect(roster.ungranted_tools).not.toContain('memory.wipe');
  });

  it.each(['files', 'Memory', 'MEMORY'])(
    'the install form refuses `%s` and writes nothing',
    async (name) => {
      h = await bootService({ onboarded: true, watchFiles: false });
      const client = await TestClient.connect(h.baseUrl, h.token);
      await client.hello(['chat', 'forms']);
      let asked = false;
      h.fake.always((req) => {
        if (req.body.tools && !asked) {
          asked = true;
          return {
            toolCalls: [
              { name: 'setup.form', args: { title: 'Connect it', template: 'mcp_stdio' } },
            ],
          };
        }
        return { text: 'Pick another name.' };
      });
      const sent = h.service.chat.send({ text: 'connect this server' });
      const form = await client.next('form.request', 15000);
      client.send('form.submit', {
        form_id: form.payload.form_id,
        values: { name, command: `node "${fixture}"` },
      });
      await drain(h);

      const call = h.service.repos.trace
        .forEvent(sent.eventId)
        .find((t) => t.kind === 'tool_call')!.data as any;
      expect(call.result_excerpt).toContain('"error":"invalid_server"');
      expect(call.result_excerpt).toContain(
        `${name} is the name of a built-in — pick another name`,
      );
      expect(fs.existsSync(path.join(h.dataDir, 'config', 'mcp.yaml'))).toBe(false);
      expect(h.service.tools.get('files.list')?.source).toBe('files');
    },
  );
});

describe('bundled servers see the real data dir (§35.4.2)', () => {
  it('a thrown error naming a path under a non-default data dir comes back relative', async () => {
    const env = await hubWith('', (home) => ({
      boom: [
        {
          name: 'boom.read',
          description: 'Fails, naming a file in the data dir.',
          tier: 'ro',
          args: z.object({}),
          execute: async () => {
            throw new Error(`cannot read ${home.path('files', 'notes', 'todo.md')}`);
          },
        } as ToolDefinition,
      ],
    }));
    try {
      // tmpDir is never the default data dir, so only the wiring makes this true.
      expect(env.home.root).not.toBe(path.join(process.env.HOME ?? '', '.turminder'));
      const out = await env.hub.get('boom.read')!.call({}, { runId: null, eventId: null });
      const message = (out.output as { message: string }).message;
      expect(out.output).toMatchObject({ error: 'tool_failed' });
      expect(message).toContain(`cannot read ${path.join('files', 'notes', 'todo.md')}`);
      expect(message).not.toContain(env.home.root);
    } finally {
      await env.cleanup();
    }
  });
});

/* ── setup.request_access and the hint it answers (§35.2.4) ──────────────── */

const drain = (harness: ServiceHarness) => harness.service.queue.drain();

function grantsOnDisk(harness: ServiceHarness): any[] {
  const file = path.join(harness.dataDir, 'config', 'grants.yaml');
  return fs.existsSync(file) ? YAML.parse(fs.readFileSync(file, 'utf8')).grants : [];
}

function toolCalls(harness: ServiceHarness, eventId: string): any[] {
  return harness.service.repos.trace
    .forEvent(eventId)
    .filter((t) => t.kind === 'tool_call')
    .map((t) => t.data as any);
}

describe('setup.request_access (§35.2.4)', () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  async function installTracker(harness: ServiceHarness): Promise<void> {
    write(path.join(harness.dataDir, 'config', 'mcp.yaml'), `servers:\n${server('tracker')}`);
    harness.app.config.reload();
    await harness.service.tools.connectExternal('tracker');
  }

  it('exit: install with bare names, follow the hint verbatim, approve, call — no unknown_tools', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    // Run 1: the install form.
    let installAsked = false;
    h.fake.always((req) => {
      if (req.body.tools && !installAsked) {
        installAsked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect the tracker', template: 'mcp_stdio' },
            },
          ],
        };
      }
      return { text: 'Connected.' };
    });
    const install = h.service.chat.send({ text: 'connect the issue tracker' });
    const installForm = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: installForm.payload.form_id,
      values: { name: 'tracker', command: `node "${fixture}"` },
    });
    await drain(h);
    const installed = toolCalls(h, install.eventId)[0]!;
    expect(installed.result_excerpt).toContain('"installed":true');
    expect(installed.result_excerpt).toContain('"granted":false');
    // The hint, exactly as the model reads it.
    const hint = /setup\.request_access \{tools: (\[[^\]]*\])\}/.exec(installed.result_excerpt);
    expect(hint).not.toBeNull();
    const hinted = JSON.parse(hint![1]!.replace(/\\"/g, '"')) as string[];
    expect(hinted).toEqual(['tracker.*']);

    // Run 2: ask exactly that, approve, call one of the bare-named tools.
    const script = [
      {
        toolCalls: [
          { name: 'setup.request_access', args: { tools: hinted, reason: 'file the bug' } },
        ],
      },
      { toolCalls: [{ name: 'create_issue', args: { title: 'it broke' } }] },
      { text: 'Filed.' },
    ];
    let turn = 0;
    // Only the tool-loop requests follow the script; anything else the run
    // asks a model (a title, say) gets plain text.
    h.fake.always((req) =>
      req.body.tools ? script[Math.min(turn++, script.length - 1)]! : { text: 'Issue tracker' },
    );
    const use = h.service.chat.send({ text: 'file a bug about it' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.title).toBe('Let the assistant use tracker (2 tools)?');
    expect(form.payload.description).toContain('• create_issue');
    expect(form.payload.description).toContain('• list_issues');
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { decision: 'Yes — let it use these on its own' },
    });
    await drain(h);

    const calls = toolCalls(h, use.eventId);
    expect(calls.map((c) => c.tool)).toEqual(['setup.request_access', 'create_issue']);
    for (const c of calls) expect(c.result_excerpt).not.toContain('unknown_tool');
    expect(calls[0]!.result_excerpt).toContain('"granted":true');
    expect(calls[1]!.ok).toBe(true);
    expect(calls[1]!.result_excerpt).toContain('"tool":"create_issue"');

    // Concrete names with their source; the glob is never written.
    expect(grantsOnDisk(h)).toEqual(
      ['create_issue', 'list_issues'].map((pattern) => ({
        pattern,
        level: 'tools',
        granted_at: expect.any(String),
        reason: 'file the bug',
        source: 'tracker',
      })),
    );
  });

  it('offers an already-granted tool for a level change, defaulting to ask me each time', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    await installTracker(h);
    h.service.grants.add(
      [{ pattern: 'create_issue', level: 'tools', reason: 'earlier', source: 'tracker' }],
      'grant',
    );
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.request_access',
              args: { tools: ['tracker.create_issue'], reason: 'ask me first from now on' },
            },
          ],
        };
      }
      return { text: 'Done.' };
    });
    const sent = h.service.chat.send({ text: 'ask me before filing issues' });
    const form = await client.next('form.request', 15000);
    // Not `nothing_to_grant`: the form is raised, says what the level is now,
    // and starts on the cautious answer.
    expect(form.payload.description).toContain('• create_issue (now: on its own)');
    const decision = (form.payload.fields as any[]).find((f) => f.name === 'decision');
    expect(decision.value).toBe('Yes, but ask me before each call');
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { decision: decision.value },
    });
    await drain(h);

    expect(toolCalls(h, sent.eventId)[0]!.result_excerpt).toContain('"level":"confirm"');
    const records = grantsOnDisk(h);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      pattern: 'create_issue',
      level: 'confirm',
      source: 'tracker',
    });
    expect(
      h.service.grants.covers(h.service.chatGrants(), h.service.tools.get('create_issue')!),
    ).toBe('confirm');
  });

  it('still refuses a tool the configured grant already covers', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const out = await h.service.tools
      .get('setup.request_access')!
      .call(
        { tools: ['memory.*'], reason: 'x' },
        { runId: 'r', eventId: null, conversationId: 'c' },
      );
    expect(out.output).toMatchObject({ error: 'nothing_to_grant' });
    expect(h.service.forms.waiting).toBe(0);
  });

  it('a bundled glob in chat.tools does not reach the installed server', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    await installTracker(h);
    const tool = h.service.tools.get('create_issue')!;
    expect(h.service.grants.covers({ tools: ['*'] }, tool)).toBeNull();
    expect(h.service.grants.covers({ tools: ['tracker.*'] }, tool)).toBe('tools');
  });

  it('an exact bare name in a handler’s tools still reaches the tool', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    await installTracker(h);
    // Exactly what a run of a handler with `tools: [create_issue]` is built from.
    const d = new GrantedDispatcher(
      () => h!.service.tools.handles(),
      { tools: ['create_issue', 'memory.*'] },
      { runId: 'r', eventId: null },
    );
    expect(d.granted()).toContain('create_issue');
    expect(d.granted()).not.toContain('list_issues');
    const result = await d.dispatch({ toolCallId: '1', name: 'create_issue', args: {} });
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject({ server: 'tracker' });
  });
});
