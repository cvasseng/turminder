import type { Command } from 'commander';
import { bootstrap } from '../app.js';
import { changeSecretsBackend } from '../core/config.js';
import { UserFacingError } from '../core/errors.js';
import type { BackendName } from '../core/secret-store/index.js';
import { globalOpts } from './common.js';

const BACKENDS: BackendName[] = ['plain', 'gpg', 'os'];

/**
 * Secret store management (§27.1, App. E). Two commands, both of which report
 * **names only** — there is no CLI path that prints a secret value, on purpose.
 */
export function registerSecretsCommand(program: Command): void {
  const secrets = program.command('secrets').description('manage the secret store');

  secrets
    .command('status')
    .description('which backend, which keys, and whether it is working')
    .action((_o, cmd: Command) => {
      const app = bootstrap(globalOpts(cmd));
      const status = app.config.secretStore.status();
      // What this machine could offer, so choosing is informed rather than a
      // guess (§27.1: the setup flow probes, then the user picks).
      const available = app.config.secretStore.available();
      process.stdout.write(
        JSON.stringify(
          {
            backend: status.backend,
            // `auto` means nobody has chosen yet; onboarding writes a concrete
            // value and from then on a broken backend is a startup failure.
            pinned: status.pinned,
            healthy: status.health.ok,
            ...(status.health.ok
              ? {}
              : { reason: status.health.reason ?? null, fix: status.health.fix ?? null }),
            keys: status.keys,
            available,
          },
          null,
          2,
        ) + '\n',
      );
      app.close();
    });

  secrets
    .command('migrate <backend>')
    .description(`move every secret to another backend (${BACKENDS.join(' | ')})`)
    .action((backend: string, _o, cmd: Command) => {
      if (!BACKENDS.includes(backend as BackendName)) {
        throw new UserFacingError(
          'unknown_backend',
          `no such backend: ${backend}`,
          `choose one of: ${BACKENDS.join(', ')}`,
        );
      }
      const app = bootstrap(globalOpts(cmd));
      // The same path `setup.secrets_backend` takes (F.9): move, pin, commit,
      // reload. Choosing the backend already in use on an unpinned install
      // pins it with nothing to move.
      const result = changeSecretsBackend(app.config, backend as BackendName);
      app.close();
      if ('error' in result) throw new UserFacingError(result.error, result.message);
      process.stdout.write(
        `moved ${result.moved.length} secret(s) from ${result.from} to ${backend}\n` +
          `${result.moved.map((k) => `  ${k}`).join('\n')}\n` +
          `\nsecrets.backend is now pinned to ${backend} in config/turminder.yaml\n`,
      );
      if (result.warning) process.stderr.write(`\nwarning: ${result.warning}\n`);
    });
}
