/**
 * One agent-mode replay job in its own process (spawned by scripts/replay-agent.ts for parallel windows): the same
 * CLI, single job (never spawns further workers). Output on stdout/stderr (the parent prefixes and logs it).
 *
 *   node --import tsx scripts/replay-agent-worker.ts agent engine --window tune
 */
import { runAgentCli, startMemoryWatchdog } from './replay-agent.ts';

startMemoryWatchdog((m) => console.error(m));

const args = process.argv.slice(2);
const w = args.indexOf('--window');
if (w >= 0 && (args[w + 1] ?? '').includes(',')) {
  console.error('replay-agent-worker: one window per worker');
  process.exitCode = 2;
} else {
  runAgentCli(args).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exitCode = 1;
    },
  );
}
