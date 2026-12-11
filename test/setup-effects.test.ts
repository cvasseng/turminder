import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import type { ToolHandle } from '../src/tools/types.js';
import { writeIntegrations } from '../src/core/config.js';
import { bootService, type ServiceHarness } from './service-harness.js';

/**
 * §35.4.3: four `setup.*` tools have a nothing-happened shape of their own, so
 * each declares an `effect` that returns null for it. The handles below are the
 * real registered ones (their `effect` is what is under test); only `call` is
 * replaced with a canned result, and the real dispatcher decides what the run
 * record would list.
 */
let h: ServiceHarness;
beforeEach(async () => {
  h = await bootService({ onboarded: true, watchFiles: false, runSources: false });
});
afterEach(async () => {
  await h?.cleanup();
});

async function effectOf(tool: string, args: Record<string, unknown>, output: unknown) {
  const real = h.service.tools.get(tool);
  expect(real, tool).not.toBeNull();
  const handle: ToolHandle = { ...real!, call: async () => ({ ok: true, output }) };
  const r = await new GrantedDispatcher(
    [handle],
    { tools: ['*'] },
    { runId: 'r', eventId: 'e' },
  ).dispatch({ toolCallId: 'c1', name: tool, args });
  return r.effect;
}

describe('setup.request_access', () => {
  const args = { tools: ['files.*'], reason: 'to read your notes' };
  it('lists no change when nothing was granted', async () => {
    const out = { granted: false, reason: 'declined', message: 'The user did not grant this.' };
    expect(await effectOf('setup.request_access', args, out)).toBeUndefined();
  });
  it('still lists the grant when one was made', async () => {
    const out = {
      granted: true,
      level: 'auto',
      patterns: ['files.read'],
      tools: ['files.read'],
    };
    expect(await effectOf('setup.request_access', args, out)).toMatch(
      /^setup\.request_access /,
    );
  });
});

describe('setup.rebuild_index', () => {
  it('lists no change when the user declined the rebuild', async () => {
    const out = { submitted: true, rebuilt: false, reason: 'declined' };
    expect(await effectOf('setup.rebuild_index', {}, out)).toBeUndefined();
  });
  it('still lists the rebuild when it ran', async () => {
    const out = { submitted: true, rebuilt: true, indexes: {} };
    expect(await effectOf('setup.rebuild_index', {}, out)).toBe('setup.rebuild_index');
  });
});

describe('setup.activate', () => {
  const args = { integration: 'google-calendar' };
  it('lists no change while a sign-in is pending', async () => {
    const out = { pending: true, auth_url: 'https://example.test/auth' };
    expect(await effectOf('setup.activate', args, out)).toBeUndefined();
  });
  it('still lists a finished activation, including one that carries granted: false', async () => {
    const done = { activated: true, integration: 'google-calendar', granted: false };
    expect(await effectOf('setup.activate', args, done)).toMatch(/^setup\.activate /);
  });
});

describe('setup.form', () => {
  const args = { title: 'Connect a server', template: 'mcp_stdio' };
  const submitted = { submitted: true, values: {}, secrets: {} };

  it('lists no change for a generic form, which writes nothing', async () => {
    const out = { ...submitted, note: 'a generic form has no template effect' };
    expect(await effectOf('setup.form', { title: 't' }, out)).toBeUndefined();
  });
  it('lists no change when the template refused (installed: false)', async () => {
    const effect = { installed: false, error: 'invalid_server', message: 'bad entry' };
    expect(await effectOf('setup.form', args, { ...submitted, effect })).toBeUndefined();
  });
  it('lists no change when the template failed with an error inside its effect', async () => {
    for (const effect of [
      { added: false, error: 'unreachable', message: 'no response' },
      { error: 'effect_failed', message: 'it threw' },
      { installed: false, connected: false, error: 'connection_failed', message: 'x' },
    ])
      expect(await effectOf('setup.form', args, { ...submitted, effect })).toBeUndefined();
  });
  it('still lists a template that installed something', async () => {
    const effect = { installed: true, connected: true, tools: ['x.y'] };
    expect(await effectOf('setup.form', args, { ...submitted, effect })).toMatch(
      /^setup\.form /,
    );
  });
  it('still lists an entry that was written though the tool layer could not connect it', async () => {
    const effect = {
      installed: true,
      connected: false,
      error: 'tool_layer_not_ready',
      message: 'the tool layer is not running yet',
    };
    expect(await effectOf('setup.form', args, { ...submitted, effect })).toMatch(
      /^setup\.form /,
    );
  });
  it('still lists a kept entry that is waiting on a browser sign-in', async () => {
    const effect = { installed: true, connected: false, needs_auth: true, granted: false };
    expect(await effectOf('setup.form', args, { ...submitted, effect })).toMatch(
      /^setup\.form /,
    );
  });
});

describe('setup.deactivate {account} (§19.6, F.9)', () => {
  const call = async (args: Record<string, unknown>) => {
    const real = h.service.tools.get('setup.deactivate')!;
    const outcome = await real.call(args, { runId: null, eventId: null });
    return outcome.output as any;
  };

  it('removes one Google account through the registered tool and keeps its token', async () => {
    const config = h.app.config;
    writeIntegrations(
      h.app.home,
      {
        integrations: {
          'google-calendar': {
            active: true,
            settings: {
              accounts: [
                { name: 'private', calendars: ['primary'] },
                { name: 'work', calendars: ['primary'] },
              ],
            },
          },
        },
      },
      'test: two accounts',
    );
    config.secretStore.merge({ GOOGLE_OAUTH_TOKEN_WORK: '{"refresh_token":"r"}' });
    config.reload();
    const out = await call({ integration: 'google-calendar', account: 'work' });
    expect(out).toMatchObject({ account: 'work', removed: true, deactivated: false });
    expect(config.secretStore.list()).toContain('GOOGLE_OAUTH_TOKEN_WORK');
  });

  it('says accounts_not_supported for an integration without accounts', async () => {
    expect(await call({ integration: 'asana', account: 'work' })).toMatchObject({
      error: 'accounts_not_supported',
    });
  });
});
