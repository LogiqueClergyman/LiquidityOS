import { describe, expect, it } from 'vitest';
import { decodeV2ExitAmounts, decodeV2ExitPrincipal, npmIface } from '../../src/venues/saucerswap-calls.ts';

/** An exit multicall result: decreaseLiquidity (principal) + collect(token0) + collect(token1) (principal + fees). */
function exitResult(principal: [bigint, bigint], collected0: [bigint, bigint], collected1: [bigint, bigint]): string {
  const results = [
    npmIface.encodeFunctionResult('decreaseLiquidity', principal),
    npmIface.encodeFunctionResult('collect', collected0),
    npmIface.encodeFunctionResult('collect', collected1),
  ];
  return npmIface.encodeFunctionResult('multicall', [results]);
}

describe('V2 exit slippage mins (2026-12-06 live incident)', () => {
  it('the mins come from the principal, not the collected total incl. fees', () => {
    // 1,000 / 2,000 principal; 50 / 120 accrued fees (> 1% slippage share): mins from the total would revert
    const raw = exitResult([1000n, 2000n], [1050n, 0n], [0n, 2120n]);
    expect(decodeV2ExitAmounts(raw, 5n)).toEqual({ amount0: 1050n, amount1: 2120n });
    expect(decodeV2ExitPrincipal(raw, 5n)).toEqual({ amount0: 1000n, amount1: 2000n });
    const keep = 9_900n;
    expect((1000n * keep) / 10_000n).toBeLessThanOrEqual(1000n);
    expect((1050n * keep) / 10_000n).toBeGreaterThan(1000n); // the old min: above the principal → revert
  });

  it('collect-only exits (liquidity 0) have no principal', () => {
    expect(decodeV2ExitPrincipal('0x', 0n)).toEqual({ amount0: 0n, amount1: 0n });
  });
});
