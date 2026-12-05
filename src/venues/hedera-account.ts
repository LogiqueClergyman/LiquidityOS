/**
 * Native Hedera account operations of the earning-mode rail (research/12 §9 one-time setup):
 *   - HTS token association (TokenAssociateTransaction): the hot account associates testnet SAUCE (and the
 *     SAUCE/WHBAR V1 LP token when the V1 twin is used). ≈ $0.05 per token.
 *   - native staking (AccountUpdateTransaction.stakedNodeId): idle HBAR earns the network staking reward;
 *     staking never locks funds. Only stakedNodeId / declineStakingReward are ever set.
 * Both are built unfrozen here and submitted through the Executor (persisted intent) or the Agent Kit plugin.
 * Pure (no I/O).
 */
import { AccountId, AccountUpdateTransaction, Hbar, TokenAssociateTransaction, TokenId } from '@hiero-ledger/sdk';

/** Max fee of an association / account update (the network fee is ≈ $0.05 per token / ≈ $0.0002). */
export const ACCOUNT_OP_MAX_FEE_HBAR = 5;
/** HTS limit on token ids per TokenAssociateTransaction (kept small on purpose). */
export const MAX_ASSOCIATE_TOKENS = 10;

export function tokenAssociateTx(accountId: string, tokenIds: readonly string[]): TokenAssociateTransaction {
  if (tokenIds.length === 0 || tokenIds.length > MAX_ASSOCIATE_TOKENS) throw new Error(`tokenAssociateTx: 1..${MAX_ASSOCIATE_TOKENS} token ids, got ${tokenIds.length}`);
  return new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds(tokenIds.map((t) => TokenId.fromString(t)))
    .setMaxTransactionFee(new Hbar(ACCOUNT_OP_MAX_FEE_HBAR));
}

export function stakeAccountTx(accountId: string, nodeId: number, declineReward = false): AccountUpdateTransaction {
  if (!Number.isInteger(nodeId) || nodeId < 0) throw new Error(`stakeAccountTx: invalid node id ${nodeId}`);
  return new AccountUpdateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setStakedNodeId(nodeId)
    .setDeclineStakingReward(declineReward)
    .setMaxTransactionFee(new Hbar(ACCOUNT_OP_MAX_FEE_HBAR));
}
