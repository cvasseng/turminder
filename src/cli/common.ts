import type { Command } from 'commander';
import type { ServiceOptions } from '../service.js';

export interface GlobalOpts {
  dataDir?: string;
  bind?: string;
}

/** Reads the global flags from wherever they were given (program or subcommand). */
export function globalOpts(cmd: Command): GlobalOpts {
  const o = cmd.optsWithGlobals<{ dataDir?: string; bind?: string }>();
  return {
    ...(o.dataDir ? { dataDir: o.dataDir } : {}),
    ...(o.bind ? { bind: o.bind } : {}),
  };
}

/**
 * What every CLI command but `serve` builds its Service with (§35.8). A command
 * may run beside a live service on the same data dir, so nothing that works in
 * the background starts: the one-shot does its own job and writes what the live
 * service should pick up. `recoverOrphans` is left off by default (§35.3.7).
 */
export const ONE_SHOT_SERVICE = {
  sweepMs: 0,
  watchMemory: false,
  watchFiles: false,
  runScheduler: false,
  runSources: false,
  runQueue: false,
  bundledDaemon: { enabled: false },
  greetOnStart: false,
} as const satisfies ServiceOptions;
