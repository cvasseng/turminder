import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ONBOARDING_GRANTS } from '../src/chat/executor.js';
import { grantFor } from '../src/cli/tools.js';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { GrantStore, type GrantSubject } from '../src/tools/grants.js';
import { tmpDir } from './helpers.js';

/**
 * `turminder tools list` answers "could this run call it?" (§11.4). It is only
 * useful if it gives the dispatcher's answer, so it decides with the same
 * matcher (§35.2.1) over the same merged grant — chat's `grants.yaml` records
 * included — rather than globbing bare names.
 */

const external = (name: string, source: string): GrantSubject => ({
  name,
  source,
  external: true,
});
const bundled = (name: string, source: string): GrantSubject => ({ name, source });

describe('tools list grant decision', () => {
  it('a broad chat grant does not reach an external tool', () => {
    const t = tmpDir('turminder-cli-tools-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    try {
      const grants = new GrantStore(home, new Config(home)).merged({
        tools: ['*'],
        confirm: [],
      });
      expect(grantFor(external('create_issue', 'github'), grants)).toBe('none');
      expect(grantFor(bundled('memory.query', 'memory'), grants)).toBe('auto');
    } finally {
      t.cleanup();
    }
  });

  it('a grants.yaml record for the server makes it granted, at the recorded level', () => {
    const t = tmpDir('turminder-cli-tools-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    try {
      const store = new GrantStore(home, new Config(home));
      store.add([{ pattern: 'create_issue', level: 'tools', source: 'github' }], 'grant');
      store.add([{ pattern: 'delete_issue', level: 'confirm', source: 'github' }], 'grant');
      const grants = store.merged({ tools: ['*'], confirm: [] });
      expect(grantFor(external('create_issue', 'github'), grants)).toBe('auto');
      expect(grantFor(external('delete_issue', 'github'), grants)).toBe('confirm');
      // The record is for github; another server's tool of the same name is not covered.
      expect(grantFor(external('create_issue', 'gitlab'), grants)).toBe('none');
    } finally {
      t.cleanup();
    }
  });

  it('confirm wins over tools, as in the dispatcher', () => {
    const grants = { tools: ['config.*'], confirm: ['config.write'] };
    expect(grantFor(bundled('config.write', 'config'), grants)).toBe('confirm');
    expect(grantFor(bundled('config.read', 'config'), grants)).toBe('auto');
  });

  it('--for onboarding reports the executor’s own onboarding grant', () => {
    const grants = { tools: [...ONBOARDING_GRANTS], confirm: [] };
    for (const name of ONBOARDING_GRANTS) {
      expect(grantFor(bundled(name, name.split('.')[0]!), grants)).toBe('auto');
    }
    expect(grantFor(bundled('setup.token_create', 'setup'), grants)).toBe('auto');
    expect(grantFor(bundled('setup.secrets_backend', 'setup'), grants)).toBe('auto');
    expect(grantFor(bundled('memory.query', 'memory'), grants)).toBe('none');
  });
});
