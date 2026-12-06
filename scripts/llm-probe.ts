/**
 * LLM provider probe: ONE complete agent session (real system prompt, all 12 tools, tool results, submit_decision
 * validation, one retry) against a FIXTURE snapshot with in-process fake tool implementations. No market data, no DB,
 * no chain, no HCS. Use it to check a new provider / model / OPENAI_COMPAT_* knob set before a dry-run or a replay:
 * a 400 on an optional parameter, a model that never calls tools, malformed tool arguments, 429s, cost per session.
 *
 *   npx tsx scripts/llm-probe.ts --yes [--llm-profile <name>] [--model <id>] [--timeout-ms 120000]
 *
 * Reads LLM_PROVIDER / OPENAI_COMPAT_* / ANTHROPIC_* / LLM_MODEL / LLM_PRICE_* from .env. Never prints a key.
 * Exit 0 = the session ended with the model's own decision (end HOLD or ACCEPTED); 1 = forced HOLD (see the control events);
 * 2 = refused (config).
 */
import { env } from '../src/config/env.ts';
import { applyLlmProfile } from '../src/config/llm-profile.ts';
import { createLoopProvider } from '../src/agentic/llm/factory.ts';
import { runSession } from '../src/agentic/session/loop.ts';
import { fakeImpls, makeSnapshot } from '../tests/agentic/session-fixtures.ts';

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const prof = applyLlmProfile(process.argv.slice(2)); // --llm-profile <name> (src/config/llm-profile.ts)
  if (prof) console.log(`LLM profile ${prof.name}: ${prof.provider} ${prof.model}${prof.host ? ` @ ${prof.host}` : ''}`);
  const e = env();
  if (e.LLM_PROVIDER === 'stub') {
    console.error('refusing: LLM_PROVIDER=stub (set openai-compatible or anthropic in .env)');
    return 2;
  }
  if (!process.argv.includes('--yes')) {
    console.error('refusing: this makes real LLM calls (one session, ≤ ~10 requests of ~9-10k input tokens). Re-run with --yes.');
    return 2;
  }
  const model = flag('model');
  let provider;
  try {
    provider = createLoopProvider(e, { ...(model ? { model } : {}) });
  } catch (err) {
    console.error(`refusing: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const settings = 'settings' in provider && typeof provider.settings === 'function' ? (provider.settings as () => Record<string, unknown>)() : {};
  console.log(`provider ${provider.name}  model ${provider.model}`);
  console.log(`settings ${JSON.stringify(settings)}`);

  const t0 = Date.now();
  const r = await runSession({
    snap: makeSnapshot(),
    provider,
    impls: fakeImpls(),
    invoker: 'direct',
    staticCacheTtl: '5m',
    requestTimeoutMs: Number(flag('timeout-ms') ?? 120_000),
  });
  const o = r.outcome;
  console.log('');
  for (const rec of r.transcript.records) {
    if (rec.type === 'response') {
      const calls = (rec.content as Array<{ type?: string; name?: string }>).filter((b) => b.type === 'tool_use').map((b) => b.name);
      console.log(`  response ${rec.n}: stop=${rec.stopReason} calls=[${calls.join(', ')}] in=${rec.usage.inputTokens ?? 0} cached=${rec.usage.cacheReadTokens ?? 0} out=${rec.usage.outputTokens ?? 0} $${rec.costUsd.toFixed(5)}`);
    } else if (rec.type === 'tool') {
      console.log(`    tool ${rec.name}${rec.isError ? ' ERROR ' + rec.output.slice(0, 160) : ''}`);
    } else if (rec.type === 'control') {
      console.log(`  control ${rec.event} ${JSON.stringify(rec.detail).slice(0, 400)}`);
    }
  }
  console.log('');
  console.log(`end ${o.end}  decision ${o.decision.decision}  confidence ${o.decision.confidence}  validation ${o.validation ? (o.validation.accepted ? 'accepted' : 'REJECTED') : 'none'}`);
  if (o.decision.target) console.log(`target ${JSON.stringify(o.decision.target.legs.map((l) => ({ pool: l.pool, widthPct: l.widthPct, fracNav: l.fracNav })))}`);
  console.log(`justification ${o.decision.justification.slice(0, 400)}`);
  console.log(`requests ${o.requests}  tool calls ${o.toolCalls}  usage ${JSON.stringify(o.usage)}  cost $${o.costUsd.toFixed(4)}  wall ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (o.costUsd === 0) console.log('note: cost 0 — model not in the price table; set LLM_PRICE_INPUT_PER_MTOK / LLM_PRICE_OUTPUT_PER_MTOK');
  return o.end === 'HOLD' || o.end === 'ACCEPTED' ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
