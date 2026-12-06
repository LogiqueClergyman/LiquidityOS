/**
 * Is an LLM provider up? One tiny request (a few tokens, no tools) through the configured adapter.
 *   npx tsx scripts/llm-ping.ts [--llm-profile <name>] [--timeout-ms 60000]
 * Exit 0 = answered, 1 = failed (the error class is printed, never the key).
 */
import { createLoopProvider } from '../src/agentic/llm/factory.ts';
import { applyLlmProfile } from '../src/config/llm-profile.ts';
import { env } from '../src/config/env.ts';

const argv = process.argv.slice(2);
const i = argv.indexOf('--timeout-ms');
const timeoutMs = i >= 0 ? Number(argv[i + 1]) : 60_000;
const prof = applyLlmProfile(argv);
const t0 = Date.now();
try {
  const p = createLoopProvider(env(), { timeoutMs });
  const r = await p.send({ system: 'Reply with exactly: OK', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }], maxTokens: 64, staticCacheTtl: '5m' });
  console.log(`up: ${prof?.name ?? 'default'} ${p.model} answered in ${Date.now() - t0} ms (stop ${r.stopReason})`);
  process.exit(0);
} catch (e) {
  console.log(`down: ${prof?.name ?? 'default'} — ${e instanceof Error ? e.message.slice(0, 200) : String(e)} (${Date.now() - t0} ms)`);
  process.exit(1);
}
