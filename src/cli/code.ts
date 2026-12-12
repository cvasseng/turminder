import type { Command } from 'commander';
import { bootstrap } from '../app.js';
import { UserFacingError } from '../core/errors.js';
import { Service } from '../service.js';
import { globalOpts, ONE_SHOT_SERVICE } from './common.js';

/**
 * `turminder code run <workspace> <command…>` (§38.3): the same run `code.run`
 * makes, from the shell — a one-shot (§35.8) that prints the streams and exits
 * with the command's own code. The container smoke check is built on it
 * (§36.5), so a refusal prints its error code, not just a sentence.
 */
export function registerCodeCommand(program: Command): void {
  const code = program
    .command('code')
    .description('code workspaces: run a command in the sandbox');

  code
    .command('run')
    .description('run a command in a workspace, inside the sandbox (§38)')
    .argument('<workspace>', 'workspace name; created on first use')
    .argument('<command...>', 'run by bash in /work (quote it to keep it one argument)')
    .action(async (workspace: string, command: string[], _opts: unknown, cmd: Command) => {
      const app = bootstrap(globalOpts(cmd));
      const service = new Service(app, { ...ONE_SHOT_SERVICE });
      try {
        await service.start();
        const tool = service.tools.get('code.run');
        if (!tool) {
          throw new UserFacingError(
            'not_available',
            'code workspaces exist on Linux only',
            'there is no sandbox on this platform, and nothing runs outside one',
          );
        }
        const res = await tool.call(
          { workspace, command: command.join(' ') },
          { runId: null, eventId: null },
        );
        // The transcript form is capped at the hub; the shell gets what the
        // tool actually returned.
        const out = (res.traceOutput ?? res.output) as Record<string, unknown>;
        if (typeof out.error === 'string') {
          if (typeof out.stdout === 'string') process.stdout.write(out.stdout);
          if (typeof out.stderr === 'string') process.stderr.write(out.stderr);
          process.stderr.write(`${out.error}: ${String(out.message ?? '')}\n`);
          process.exitCode = 1;
          return;
        }
        process.stdout.write(String(out.stdout ?? ''));
        process.stderr.write(String(out.stderr ?? ''));
        if (typeof out.note === 'string') process.stderr.write(`note: ${out.note}\n`);
        process.exitCode = typeof out.exit_code === 'number' ? out.exit_code : 1;
      } finally {
        await service.stop();
        app.close();
      }
    });
}
